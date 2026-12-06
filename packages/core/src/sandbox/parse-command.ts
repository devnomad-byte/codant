/**
 * shell 命令解析（DDD16 S2）：把复合命令拆成子命令数组，逐条评估。
 * codex shell-command crate 的精简版（bash -lc 展开+引号/转义/管道/控制流）。
 */

export interface ParsedCommand {
  readonly argv: readonly string[];
  readonly source: string; // 原始命令行片段
}

type ShellSyntax = "cmd" | "posix";
const HOST_SYNTAX: ShellSyntax = process.platform === "win32" ? "cmd" : "posix";
const POSIX_SHELL = /^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh|dash)$/;

/** A single argv cannot silently absorb another command's control operator. */
export function tokenize(line: string, syntax: ShellSyntax = HOST_SYNTAX): string[] | undefined {
  const parts = scanCommands(line, syntax, false);
  return parts?.length === 1 ? [...(parts[0]?.argv ?? [])] : undefined;
}

/**
 * 展开复合命令为子命令列表（codex commands_for_exec_policy 同款）。
 * bash -lc "a && b" → [{argv: ["a"...], source: "a && b"}...]
 */
export function splitSubCommands(
  command: string,
  syntax: ShellSyntax = HOST_SYNTAX,
): ParsedCommand[] | undefined {
  const outer = scanCommands(command, syntax, true);
  if (outer === undefined) return undefined;
  const parts: ParsedCommand[] = [];
  for (const part of outer) {
    if (POSIX_SHELL.test(part.argv[0] ?? "")) {
      // The real outer shell must supply exactly one complete script argument.
      if (part.argv.length !== 3 || !["-c", "-lc"].includes(part.argv[1] ?? "")) return undefined;
      const inner = scanCommands(part.argv[2] ?? "", "posix", true);
      if (inner === undefined || inner.some((command) => POSIX_SHELL.test(command.argv[0] ?? "")))
        return undefined;
      parts.push(...inner);
    } else parts.push(part);
  }
  return parts;
}

/** Finite word-only grammar; syntax it cannot prove remains on the existing approval path. */
function scanCommands(
  text: string,
  syntax: ShellSyntax,
  splitControls: boolean,
): ParsedCommand[] | undefined {
  if (/[\0\r]/u.test(text)) return undefined;
  const parts: ParsedCommand[] = [];
  let argv: string[] = [],
    word = "",
    wordStarted = false,
    quote: "'" | '"' | undefined,
    start = 0,
    lastControl: string | undefined;
  const finishWord = (): void => {
    if (wordStarted) argv.push(word);
    word = "";
    wordStarted = false;
  };
  const finishCommand = (end: number): boolean => {
    finishWord();
    const program = argv[0];
    if (!program) return false;
    // Control constructs and reinterpreting builtins are not ordinary argv.
    if (
      syntax === "posix"
        ? /^[A-Za-z_][A-Za-z0-9_]*=/.test(program) ||
          /^(?:!|if|then|elif|else|fi|for|while|until|do|done|case|esac|in|select|function|time|eval|exec|command|builtin)$/.test(
            program,
          )
        : program.startsWith("@") || /^(?:if|for|call|cmd(?:\.exe)?)$/i.test(program)
    )
      return false;
    parts.push({ argv, source: text.slice(start, end).trim() });
    argv = [];
    return true;
  };

  for (let index = 0; index < text.length; index++) {
    const ch = text[index] ?? "";
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else word += ch;
      continue;
    }
    if (syntax === "cmd" && (ch === "%" || ch === "!")) return undefined;
    if (quote === '"') {
      if (ch === '"') {
        if (syntax === "cmd" && text[index - 1] === "\\") return undefined;
        quote = undefined;
      } else if (syntax === "posix" && ch === "\\") {
        const next = text[index + 1];
        if (next === undefined) return undefined;
        if ('$`"\\\n'.includes(next)) {
          if (next !== "\n") word += next;
          index++;
        } else word += ch;
      } else if (syntax === "posix" && (ch === "$" || ch === "`")) return undefined;
      else word += ch;
      continue;
    }
    if (ch === '"' || (syntax === "posix" && ch === "'")) {
      // cmd /s /c's leading whole-string quote rules need the real interpreter.
      if (syntax === "cmd" && argv.length === 0) return undefined;
      quote = ch;
      wordStarted = true;
      continue;
    }
    if (ch === (syntax === "cmd" ? "^" : "\\")) {
      const next = text[index + 1];
      if (
        next === undefined ||
        (syntax === "cmd" &&
          (next === "\n" || next === "%" || next === "!" || (next === '"' && argv.length === 0)))
      )
        return undefined;
      if (next !== "\n") {
        word += next;
        wordStarted = true;
      }
      index++;
      continue;
    }
    if (
      "<>()".includes(ch) ||
      (syntax === "posix" && ("$`{}[]*?~".includes(ch) || (ch === "#" && !wordStarted)))
    )
      return undefined;
    if (ch === "&" || ch === "|" || ch === "\n" || (syntax === "posix" && ch === ";")) {
      if (!splitControls) return undefined;
      const paired = (ch === "&" || ch === "|") && text[index + 1] === ch;
      const operator = paired ? ch + ch : ch;
      if (!finishCommand(index)) {
        if (ch !== "\n" || lastControl !== undefined) return undefined;
      }
      lastControl = operator;
      if (paired) index++;
      start = index + 1;
      continue;
    }
    if (ch === " " || ch === "\t") finishWord();
    else {
      word += ch;
      wordStarted = true;
    }
  }
  if (quote !== undefined) return undefined;
  if (wordStarted || argv.length > 0) {
    if (!finishCommand(text.length)) return undefined;
  } else if (lastControl === "&&" || lastControl === "||" || lastControl === "|") return undefined;
  return parts.length === 0 ? undefined : parts;
}

/** 提取变量赋值前缀（FOO=bar cmd → cmd）。 */
export function stripEnvAssignments(argv: readonly string[]): string[] {
  const result = [...argv];
  while (result.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(result[0] ?? "")) {
    result.shift();
  }
  return result;
}

/** 检查命令是否包含 shell 元字符（需要 Prompt 而非 Allow）。 */
export function hasShellMetacharacters(command: string): boolean {
  return /[`$(){}\[\]<>~!*?\\]/.test(command);
}
