/** A single bounded, value-free frame from the exact automatically spawned daemon. */
import { dirname, isAbsolute, join } from "node:path";
import {
  McpConfigDiagnosticError,
  UserConfigParseError,
  UserConfigReadError,
} from "@codant/core/model-config-errors";
import { isMcpConfigHintKey, MCP_CONFIG_HINTS } from "@codant/core/mcp-config-diagnostic";
import type { McpConfigHintKey } from "@codant/core/mcp-config-diagnostic";

export const STARTUP_CHANNEL_ENV = "CODANT_INTERNAL_STARTUP_CHANNEL_V1";
export const STARTUP_FRAME_LIMIT = 512;

export type StartupDiagnostic =
  | { readonly version: 1; readonly kind: "mcp_config"; readonly hintKey: McpConfigHintKey }
  | { readonly version: 1; readonly kind: "user_config_read" }
  | { readonly version: 1; readonly kind: "user_config_invalid" }
  | { readonly version: 1; readonly kind: "runtime_directory" }
  | { readonly version: 1; readonly kind: "daemon_lock_recovery" }
  | { readonly version: 1; readonly kind: "task_store_recovery" }
  | { readonly version: 1; readonly kind: "command_rule_ancestor"; readonly depth: number };

/** Do not infer a diagnostic from a wrapped cause or an aggregate cleanup failure. */
export function classifyStartupError(error: unknown): StartupDiagnostic | undefined {
  try {
    if (error instanceof McpConfigDiagnosticError) {
      const hintKey = error.hintKey;
      return isMcpConfigHintKey(hintKey) ? { version: 1, kind: "mcp_config", hintKey } : undefined;
    }
    if (error instanceof UserConfigReadError) return { version: 1, kind: "user_config_read" };
    if (error instanceof UserConfigParseError) return { version: 1, kind: "user_config_invalid" };
  } catch {
    // An untrusted error or getter cannot create an asserted startup fact.
  }
  return undefined;
}

/** Copy just the fixed fields so callers cannot inject properties or a custom toJSON. */
function canonicalDiagnostic(value: unknown): StartupDiagnostic | undefined {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const row = value as Record<string, unknown>;
    const keys = Reflect.ownKeys(row);
    if (!Object.hasOwn(row, "version") || !Object.hasOwn(row, "kind")) return undefined;
    const version = row.version,
      kind = row.kind;
    if (version !== 1) return undefined;
    if (kind === "mcp_config" && keys.length === 3 && Object.hasOwn(row, "hintKey")) {
      const hintKey = row.hintKey;
      return isMcpConfigHintKey(hintKey) ? { version: 1, kind: "mcp_config", hintKey } : undefined;
    }
    if (kind === "command_rule_ancestor" && keys.length === 3 && Object.hasOwn(row, "depth")) {
      const depth = row.depth;
      return typeof depth === "number" && Number.isSafeInteger(depth) && depth >= 0 && depth <= 128
        ? { version: 1, kind, depth }
        : undefined;
    }
    if (
      keys.length === 2 &&
      (kind === "user_config_read" ||
        kind === "user_config_invalid" ||
        kind === "runtime_directory" ||
        kind === "daemon_lock_recovery" ||
        kind === "task_store_recovery")
    )
      return { version: 1, kind };
  } catch {
    // Reject hostile objects rather than serializing their contents.
  }
  return undefined;
}

/** Output is canonical JSON followed by exactly one LF. */
export function encodeStartupDiagnostic(diagnostic: StartupDiagnostic): Uint8Array {
  const value = canonicalDiagnostic(diagnostic);
  if (value === undefined) throw new TypeError("Invalid startup diagnostic");
  const bytes = new TextEncoder().encode(`${JSON.stringify(value)}\n`);
  if (bytes.byteLength > STARTUP_FRAME_LIMIT) throw new TypeError("Invalid startup diagnostic");
  return bytes;
}

/** UTF-8, schema and every byte must match one canonical frame. */
export function decodeStartupDiagnostic(frame: Uint8Array): StartupDiagnostic | undefined {
  try {
    if (
      !(frame instanceof Uint8Array) ||
      frame.byteLength < 1 ||
      frame.byteLength > STARTUP_FRAME_LIMIT
    )
      return undefined;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(frame);
    const value = canonicalDiagnostic(JSON.parse(text) as unknown);
    if (value === undefined) return undefined;
    const expected = encodeStartupDiagnostic(value);
    if (frame.byteLength !== expected.byteLength || expected.some((byte, i) => frame[i] !== byte))
      return undefined;
    return value;
  } catch {
    return undefined;
  }
}

export function describeStartupDiagnostic(
  diagnostic: StartupDiagnostic,
  dataRoot?: string,
  ascii = false,
): string {
  const value = canonicalDiagnostic(diagnostic);
  if (value === undefined) throw new TypeError("Invalid startup diagnostic");
  if (value.kind === "mcp_config")
    return ascii
      ? `${value.hintKey}. Check the MCP settings in your user configuration.`
      : `本次后台启动时 MCP 配置校验失败；${MCP_CONFIG_HINTS[value.hintKey]}`;
  if (value.kind === "user_config_read")
    return ascii
      ? "Could not read user configuration. Check the file and read permissions."
      : "本次后台启动无法确认用户配置读取；请检查配置文件与读取权限";
  if (value.kind === "daemon_lock_recovery")
    return ascii
      ? "The daemon lock has no readable owner. Run codant serve --recover-lock to preserve it and start in the foreground."
      : "后台锁的归属记录无法读取。运行 codant serve --recover-lock 可保留原记录并在前台启动。";
  if (value.kind === "task_store_recovery")
    return ascii
      ? "The task database needs SQLite recovery. Run codant serve --recover-task-store. Keep the database and its journal."
      : "任务库需要 SQLite 恢复。请保留数据库与回滚日志，并运行 codant serve --recover-task-store。";
  if (value.kind === "runtime_directory") {
    const generic = ascii
      ? "Data directory or task database check failed. Check ownership, permissions and links. Keep existing data."
      : "本次后台启动时数据目录或任务库文件检查未通过；请检查所有者、访问权限及链接，保留已有数据";
    const visible =
      dataRoot !== undefined && isAbsolute(dataRoot)
        ? visibleLocalPath(dataRoot, ascii)
        : undefined;
    if (ascii)
      return visible === undefined
        ? `${generic} Run codant ping. If the daemon is not running, run codant serve for details.`
        : `${generic} Data root: ${visible}`;
    return visible === undefined
      ? `${generic}；可运行 codant serve 查看启动诊断`
      : `${generic}；数据根：${visible}`;
  }
  if (value.kind === "command_rule_ancestor") {
    const generic = ascii
      ? "Command rules directory failed a safety check. Run codant ping. If the daemon is not running, run codant serve for the directory."
      : "本次后台启动时命令规则目录的安全检查未通过；请运行 codant serve 查看具体目录";
    if (dataRoot === undefined || !isAbsolute(dataRoot)) return generic;
    let path = join(dataRoot, "permissions");
    for (let depth = 0; depth < value.depth; depth += 1) {
      const parent = dirname(path);
      if (parent === path) return generic;
      path = parent;
    }
    const visible = visibleLocalPath(path, ascii);
    if (visible === undefined) return generic;
    return ascii
      ? `Command rules directory failed a safety check. Directory: ${visible} Check ownership and access permissions.`
      : `本次后台启动时命令规则目录的安全检查未通过；受检目录：${visible}；请检查该目录的所有者及访问权限`;
  }
  return ascii
    ? "User configuration is invalid. Check the configuration file."
    : "本次后台启动时用户配置无效；请检查配置文件";
}

function visibleLocalPath(path: string, ascii: boolean): string | undefined {
  const unsafe = ascii ? /[^\x20-\x7e]/gu : /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;
  const visible =
    path.match(unsafe) !== null
      ? (ascii ? "JSON-escaped " : "JSON 转义 ") +
        JSON.stringify(path).replace(unsafe, (character) =>
          character
            .split("")
            .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
            .join(""),
        )
      : path;
  return Buffer.byteLength(visible, "utf8") > 2048 ? undefined : visible;
}
