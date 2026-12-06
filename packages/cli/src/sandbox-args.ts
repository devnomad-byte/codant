import { isAbsolute } from "node:path";
import {
  sandboxResourcesParamsSchema,
  sandboxStatusParamsSchema,
  type SandboxResourcesParams,
  type SandboxStatusParams,
} from "@codant/api/sandbox";

export const sandboxHelp = `codant sandbox status [--workspace ABSOLUTE_PATH] [--mode read-only|workspace-write] [--offline] [--json]
codant sandbox resources [--workspace ABSOLUTE_PATH] [--cursor CURSOR] [--limit 1..32] [--offline] [--json]
codant sandbox setup [--json]
status/resources 只读；在线查询现有 daemon，--offline 不启动 daemon，运行状态未确认。
未指定 --workspace 时检查当前 CLI/TUI 工作目录。
资源按页读取；保留原 workspace/limit，使用返回的 nextCursor 继续。
setup 是显式本机初始化，Windows 可能请求 UAC；取消或失败不会自动重试。
历史记录长期保留，诊断命令不清理目录或改变沙箱权限。`;

export type SandboxCommand =
  | { kind: "help" }
  | { kind: "setup"; json: boolean }
  | { kind: "status"; params: SandboxStatusParams; offline: boolean; json: boolean }
  | { kind: "resources"; params: SandboxResourcesParams; offline: boolean; json: boolean };

/** Shell arrays and TUI quoted words share validation; backslashes in Windows paths stay literal. */
export function parseSandboxArgs(
  input: readonly string[] | string,
  display?: { readonly ascii: boolean; readonly help: string },
): SandboxCommand {
  const help = display?.help ?? sandboxHelp;
  const label = (en: string, zh: string) => (display?.ascii === true ? en : zh);
  let args: readonly string[];
  if (typeof input === "string") {
    if (/[\r\n]/u.test(input))
      throw new Error(
        label(
          "/sandbox only accepts one command line. Draft kept.",
          "/sandbox 只接受单行命令；草稿保留。",
        ),
      );
    const words: string[] = [];
    let word = "",
      quote: string | undefined,
      started = false;
    for (const character of input) {
      if (quote !== undefined) {
        if (character === quote) quote = undefined;
        else word += character;
      } else if (character === "'" || character === '"') {
        quote = character;
        started = true;
      } else if (/\s/u.test(character)) {
        if (started) words.push(word);
        word = "";
        started = false;
      } else {
        word += character;
        started = true;
      }
    }
    if (quote !== undefined)
      throw new Error(
        label(
          "Unclosed quote in the sandbox query. Draft kept.",
          "沙箱查询的引号未闭合；草稿保留。",
        ),
      );
    if (started) words.push(word);
    args = words;
  } else args = input;
  const first = args[0];
  if (first !== undefined && ["help", "--help", "-h"].includes(first) && args.length === 1)
    return { kind: "help" };
  const implicitStatus = first === undefined || first.startsWith("--");
  const kind = implicitStatus ? "status" : first;
  if (kind !== "status" && kind !== "resources" && kind !== "setup") throw new Error(help);
  const params: Record<string, unknown> = {},
    seen = new Set<string>();
  let offline = false,
    json = false;
  for (let index = implicitStatus ? 0 : 1; index < args.length; index++) {
    const flag = args[index];
    if (flag === undefined || seen.has(flag))
      throw new Error(
        label("Duplicate or invalid sandbox option.", "重复或无效的沙箱参数。") + "\n" + help,
      );
    seen.add(flag);
    if (flag === "--json") {
      json = true;
      continue;
    }
    if (flag === "--offline" && kind !== "setup") {
      offline = true;
      continue;
    }
    const allowed =
      kind === "status"
        ? ["--workspace", "--mode"]
        : kind === "resources"
          ? ["--workspace", "--cursor", "--limit"]
          : [];
    if (!allowed.includes(flag)) throw new Error(help);
    const value = args[++index];
    if (!value || value.startsWith("--"))
      throw new Error(
        label("Missing value for a sandbox option.", "沙箱参数缺少值。") + "\n" + help,
      );
    if (flag === "--workspace" && !isAbsolute(value))
      throw new Error(
        label("--workspace requires an absolute path.", "--workspace 需要绝对路径。"),
      );
    params[flag.slice(2)] = flag === "--limit" ? Number(value) : value;
  }
  if (kind === "setup") return { kind, json };
  params.workspace ??= process.cwd();
  const parsed = (
    kind === "status" ? sandboxStatusParamsSchema : sandboxResourcesParamsSchema
  ).safeParse(params);
  if (!parsed.success)
    throw new Error(label("Invalid sandbox query options.", "沙箱查询参数无效。") + "\n" + help);
  return kind === "status"
    ? { kind, params: sandboxStatusParamsSchema.parse(params), offline, json }
    : { kind, params: sandboxResourcesParamsSchema.parse(params), offline, json };
}
