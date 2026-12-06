import { listMemoryResiduals, readMemoryResidual } from "@codant/api/client";

export const memoryRecoveryHelp =
  "memory recovery list [--scope project|user|all] [--cursor <续点>] [--limit 1..20] | memory recovery show <候选令牌>";

const chinese = {
  usage: "用法：" + memoryRecoveryHelp,
  scopeError: "范围须为 project、user 或 all",
  limitError: "每页数量须为 1..20",
  local: "本机只读候选；本次查询未启动后台，已有后台可能仍在运行且数据根可能不同。",
  root: "记忆根：",
  scope: "；范围：",
  owner: "所属桶：",
  bucket: "桶：",
  file: "文件：",
  previewState: "疑似未完成或仍在写入，完整性未知；原文件未修改。",
  bytes: (size: number, read: number) => "总计 " + size + " 字节；本次读取 " + read + " 字节",
  truncated: "（仅前段，后续未展示）。",
  end: "。",
  trailing: "截断边界的不完整 UTF-8 字节可能未显示。",
  hex: "不是完整有效的 UTF-8；以下为已读取字节的十六进制：",
  utf8: "以下是转义后的 UTF-8 预览（控制字符使用 \\u 转义，复制所得不是原字节）：",
  save: [
    "可先进入 Codant 交互界面，人工整理后输入 /remember --scope user -- <内容> 或",
    "/remember --scope project -- <内容> 另存；项目卡先切换目标工作区。另存需要后台。",
    "内容会整理/脱敏，不等于恢复原字节或证明原文完整。",
  ],
  privatePreview: "此预览不会自动写入 Codant 历史或发送模型；终端可能保留屏幕回滚。",
  coverage: [
    "只检查 topics 下空文件或首字节为 NUL 的 .md；其他截断未必能发现。",
    "单次最多检查 5000 个目录项；超过 64 MiB 或无法确认的文件会标为未确认。",
    "候选可能仍在写入或不完整，文件归属与内容完整性均未确认；原文件不修改。",
  ],
  empty: "本页没有可核对的候选；不代表所有历史文件完整。",
  uncertain: "状态：无法确认（路径、链接、权限、大小或读取期间发生变化），请手动核查。",
  size: (bytes: number) => "候选大小：" + bytes + " 字节",
  show: "查看：",
  next: "下一页：",
  showBelow: "查看命令见下方。",
  nextBelow: "下一页命令见下方。",
  copy: "每条命令可用 /copy select 单独复制后粘贴。",
};

const english: typeof chinese = {
  usage:
    "Usage: /memory recovery list [--scope project|user|all] [--cursor <cursor>] [--limit 1..20] | /memory recovery show <token>",
  scopeError: "Scope must be project, user or all.",
  limitError: "Page size must be 1..20.",
  local:
    "Local read-only candidates. This query did not start the daemon. A running daemon may use a different data directory.",
  root: "Memory root: ",
  scope: " | Scope: ",
  owner: "Owning bucket: ",
  bucket: "Bucket: ",
  file: "File: ",
  previewState:
    "The file may be incomplete or still being written. Integrity is unknown. The original file is unchanged.",
  bytes: (size, read) => size + " bytes total. Read " + read + " bytes",
  truncated: " (start only).",
  end: ".",
  trailing: "Incomplete UTF-8 at the truncation boundary may be omitted.",
  hex: "The bytes are not complete valid UTF-8. Hex preview:",
  utf8: "Escaped UTF-8 preview. Copying this text does not reproduce the original bytes:",
  save: [
    "To save reviewed text in a new card, use /remember --scope user -- <text> or",
    "/remember --scope project -- <text> in the destination workspace. Saving requires the daemon.",
    "Saved text is processed and redacted. Review does not establish that the original was complete.",
  ],
  privatePreview:
    "This preview is not sent to the model or saved to Codant history. Terminal scrollback may retain it.",
  coverage: [
    "Checks only empty .md files or those starting with NUL under topics. Other incomplete files may be missed.",
    "Checks up to 5,000 directory entries per scan. Files over 64 MiB or that cannot be verified are marked uncertain.",
    "Candidates may be incomplete or still being written. Ownership and integrity are unconfirmed. Originals are unchanged.",
  ],
  empty: "No candidates on this page. Other history files may still be incomplete.",
  uncertain:
    "Status: uncertain. Verify the path, links, permissions, size and any changes during read.",
  size: (bytes) => "Candidate size: " + bytes + " bytes",
  show: "Show: ",
  next: "Next page: ",
  showBelow: "See the preview command below.",
  nextBelow: "See the next-page command below.",
  copy: "Use /copy select to copy each command separately.",
};

const listAgain =
  " Run /memory recovery list again in the original scope, data directory and workspace.";
// Exact messages from the local recovery reader. Unknown diagnostics keep terminal escaping.
const asciiReadErrors: ReadonlyMap<string, string> = new Map([
  ["记忆查询令牌无效，请重新列出", "The recovery token or cursor is invalid." + listAgain],
  [
    "记忆候选令牌与本机数据根不匹配，请重新列出",
    "The candidate token does not match these recovery files." + listAgain,
  ],
  [
    "记忆根目录或其文件身份无法确认，未读取",
    "The memory folder or its identity could not be verified. No verified result was returned.",
  ],
  [
    "记忆根目录在读取期间变化，请重新查询",
    "The memory folder changed during the read." + listAgain,
  ],
  ["记忆只读资源关闭未确认", "Closure of the read-only resources is unconfirmed."],
  [
    "上次记忆只读句柄关闭仍未确认",
    "Closure of the previous read-only handles is still unconfirmed.",
  ],
  [
    "记忆只读查询及句柄关闭均未确认",
    "The read-only query and handle closure are both unconfirmed.",
  ],
  ["记忆目录身份无法确认", "The memory directory identity could not be verified."],
  [
    "记忆目录超过本次 5000 项扫描预算，未报告完整结果",
    "The directory exceeded the 5,000 entry scan limit. The complete results are unavailable.",
  ],
  ["记忆目录读取及关闭均未确认", "The directory read and handle closure are both unconfirmed."],
  ["记忆目录在读取期间变化", "The memory directory changed during the read." + listAgain],
  ["记忆候选目录已变化", "The candidate directory changed." + listAgain],
  ["记忆候选目录身份无法确认", "The candidate directory identity could not be verified."],
  ["记忆候选已变化", "The candidate changed." + listAgain],
  ["记忆候选目录在读取期间变化", "The candidate directory changed during the read." + listAgain],
  ["记忆候选范围无效", english.scopeError],
  ["每页数量须为 1..20", english.limitError],
  ["记忆目录已变化，请重新列出", "The memory directory changed." + listAgain],
  [
    "项目记忆目录含链接，未报告完整结果",
    "The project memory directory contains a link. The complete results are unavailable.",
  ],
  [
    "项目记忆目录名称无法安全检查",
    "The project memory directory name could not be checked safely.",
  ],
  ["记忆候选文件名无法安全检查", "The candidate file name could not be checked safely."],
  ["记忆只读句柄关闭未确认", "Closure of the read-only handle is unconfirmed."],
  [
    "记忆候选列表已变化或续点不匹配，请重新列出",
    "The candidate list changed or the cursor does not match." + listAgain,
  ],
  ["记忆根目录已变化，请重新列出", "The memory folder changed." + listAgain],
  ["记忆候选已变化，请重新列出", "The candidate changed." + listAgain],
  [
    "该文件已不是空文件或 NUL 候选，请重新列出",
    "The file no longer qualifies as an empty or NUL-prefixed candidate." + listAgain,
  ],
]);

function throwRecoveryReadError(error: unknown, ascii: boolean): never {
  if (ascii && error instanceof Error) {
    const translated = asciiReadErrors.get(error.message);
    if (translated !== undefined) throw new Error(translated, { cause: error });
  }
  throw error;
}

export function memoryRecoveryVisible(text: string, ascii = false): string {
  return visible(text, false, ascii);
}

/** Never send control sequences or bidirectional controls from a memory file to a terminal. */
function visible(text: string, preserveNewline: boolean, ascii: boolean): string {
  const pattern = ascii ? /[^\x20-\x7e]|\\/gu : /[\p{Cc}\p{Cf}]/gu;
  return text.replace(pattern, (character) => {
    if (preserveNewline && character === "\n") return character;
    if (character === "\\") return "\\\\";
    const point = character.codePointAt(0) ?? 0;
    return point <= 0xffff
      ? "\\u" + point.toString(16).padStart(4, "0")
      : "\\u{" + point.toString(16) + "}";
  });
}

export async function memoryRecoveryText(args: readonly string[], cwd: string): Promise<string> {
  return (await memoryRecoveryOutput(args, cwd, "cli")).text;
}

export async function memoryRecoveryOutput(
  args: readonly string[],
  cwd: string,
  mode: "cli" | "tui" | "ascii",
): Promise<{ text: string; commands: string[] }> {
  const [action, ...rest] = args;
  const ascii = mode === "ascii";
  const tui = mode !== "cli";
  const messages = ascii ? english : chinese;
  const prefix = tui ? "/" : "codant ";
  const escaped = (value: string) => memoryRecoveryVisible(value, ascii);
  if (action === "show") {
    if (rest.length !== 1 || rest[0] === undefined) throw new Error(messages.usage);
    const value = await readMemoryResidual(rest[0]).catch((error: unknown) => {
      throwRecoveryReadError(error, ascii);
    });
    const view =
      value.encoding === "hex"
        ? messages.hex + "\n" + value.content
        : messages.utf8 + "\n" + visible(value.content, true, ascii);
    return {
      text: [
        messages.local,
        messages.root + escaped(value.root),
        messages.owner + escaped(value.bucket),
        messages.file + escaped(value.path),
        messages.previewState,
        messages.bytes(value.size, value.readBytes) +
          (value.truncated ? messages.truncated : messages.end),
        ...(value.truncated && value.encoding === "utf8" ? [messages.trailing] : []),
        view,
        ...messages.save,
        ...(tui ? [messages.privatePreview] : []),
      ].join("\n"),
      commands: [],
    };
  }
  if (action !== "list") throw new Error(messages.usage);
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i],
      value = rest[i + 1];
    if (
      !key ||
      !["--scope", "--cursor", "--limit"].includes(key) ||
      flags.has(key) ||
      !value ||
      value.startsWith("--")
    )
      throw new Error(messages.usage);
    flags.set(key, value);
  }
  const scope = flags.get("--scope") ?? "project";
  if (scope !== "project" && scope !== "user" && scope !== "all")
    throw new Error(messages.scopeError);
  const rawLimit = flags.get("--limit");
  const cursor = flags.get("--cursor");
  if (rawLimit !== undefined && !/^(?:[1-9]|1\d|20)$/u.test(rawLimit))
    throw new Error(messages.limitError);
  const result = await listMemoryResiduals({
    cwd,
    scope,
    limit: rawLimit === undefined ? (tui ? 5 : 20) : Number(rawLimit),
    ...(cursor === undefined ? {} : { cursor }),
  }).catch((error: unknown) => {
    throwRecoveryReadError(error, ascii);
  });
  const lines = [
    messages.local,
    messages.root + escaped(result.root) + messages.scope + result.scope,
    ...messages.coverage,
  ];
  const commands: string[] = [];
  const addCommand = (command: string, label: string, below: string) => {
    if (tui) commands.push(command);
    lines.push(tui ? below : label + command);
  };
  if (result.data.length === 0) lines.push(messages.empty);
  for (const item of result.data) {
    lines.push(messages.bucket + escaped(item.bucket), messages.file + escaped(item.path));
    if (item.status === "uncertain" || item.size === undefined || item.token === undefined) {
      lines.push(messages.uncertain);
      continue;
    }
    lines.push(messages.size(item.size));
    addCommand(prefix + "memory recovery show " + item.token, messages.show, messages.showBelow);
  }
  if (result.nextCursor !== undefined)
    addCommand(
      prefix +
        "memory recovery list --scope " +
        scope +
        " --cursor " +
        result.nextCursor +
        (rawLimit ? " --limit " + rawLimit : ""),
      messages.next,
      messages.nextBelow,
    );
  if (commands.length) lines.push(messages.copy);
  return { text: lines.join("\n"), commands };
}
